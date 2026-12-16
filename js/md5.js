/**
 * GameSS Web - MD5 计算
 *
 * 浏览器的 WebCrypto (crypto.subtle) **不支持 MD5**，只有 SHA 系列，
 * 而 manifest.json 里存的必须是 MD5（和安卓版 MessageDigest.getInstance("MD5") 一致），
 * 所以这里必须自带一份实现。
 *
 * 用法分两种：
 *  - md5Bytes(bytes)      一次性算一小块缓冲区（内部使用）
 *  - md5File(file, opts)  对大文件分块读取流式计算，避免把整个文件读进内存
 *
 * 实现是标准的 RFC 1321 MD5，输出 32 位小写 hex，与安卓版
 *   digest.digest().joinToString("") { "%02x".format(it) }
 * 完全一致。
 */

/** 每个分块读取的大小：4MB。20MB 的存档大约 5 块。 */
const CHUNK_SIZE = 4 * 1024 * 1024;

/** 预计算的正弦表 */
const K = new Int32Array([
  0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee,
  0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
  0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be,
  0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
  0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa,
  0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
  0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
  0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
  0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c,
  0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
  0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05,
  0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
  0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039,
  0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
  0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1,
  0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
]);

/** 每轮的循环左移位数 */
const S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

/**
 * MD5 流式计算器。
 *
 * 维护一个 64 字节的块缓冲区，accept() 可以喂任意长度的数据，
 * 最后 digest() 补齐 padding 得到 32 位 hex。
 */
export class Md5 {
  constructor() {
    // 初始状态（RFC 1321 4.3.1）
    this.a = 0x67452301;
    this.b = 0xefcdab89 | 0;
    this.c = 0x98badcfe | 0;
    this.d = 0x10325476;

    // 块缓冲：当前凑不满 64 字节的数据先放在这里
    this.buffer = new Uint8Array(64);
    this.bufferLength = 0;
    /** 已经处理过的总字节数（用于末尾长度字段） */
    this.totalLength = 0;

    // 单块处理用的临时数组，避免每轮都新建
    this.words = new Int32Array(16);
  }

  /**
   * 喂入一段数据。
   * @param {Uint8Array} bytes
   */
  accept(bytes) {
    if (!bytes || bytes.length === 0) return;
    this.totalLength += bytes.length;

    let offset = 0;

    // 先把缓冲补满
    if (this.bufferLength > 0) {
      const need = 64 - this.bufferLength;
      const take = Math.min(need, bytes.length);
      this.buffer.set(bytes.subarray(0, take), this.bufferLength);
      this.bufferLength += take;
      offset = take;

      if (this.bufferLength === 64) {
        this.processBlock(this.buffer, 0);
        this.bufferLength = 0;
      }
    }

    // 处理完整的 64 字节块
    while (offset + 64 <= bytes.length) {
      this.processBlock(bytes, offset);
      offset += 64;
    }

    // 剩下的留到下次
    if (offset < bytes.length) {
      this.buffer.set(bytes.subarray(offset), 0);
      this.bufferLength = bytes.length - offset;
    }
  }

  /**
   * 结束计算，返回 32 位小写 hex。
   * @returns {string}
   */
  digest() {
    // 记录原始长度（单位：bit），放在最后 8 字节
    const bitLengthLow = (this.totalLength * 8) >>> 0;
    const bitLengthHigh = Math.floor(this.totalLength / 536870912); // totalLength*8 / 2^32

    // padding：先补 0x80，再补 0 到 56 字节，最后 8 字节放长度
    const padLength = this.bufferLength < 56 ? 56 - this.bufferLength : 120 - this.bufferLength;
    const padding = new Uint8Array(padLength + 8);
    padding[0] = 0x80;

    // 小端写入 64 位长度
    padding[padLength] = bitLengthLow & 0xff;
    padding[padLength + 1] = (bitLengthLow >>> 8) & 0xff;
    padding[padLength + 2] = (bitLengthLow >>> 16) & 0xff;
    padding[padLength + 3] = (bitLengthLow >>> 24) & 0xff;
    padding[padLength + 4] = bitLengthHigh & 0xff;
    padding[padLength + 5] = (bitLengthHigh >>> 8) & 0xff;
    padding[padLength + 6] = (bitLengthHigh >>> 16) & 0xff;
    padding[padLength + 7] = (bitLengthHigh >>> 24) & 0xff;

    // accept 会再次累加 totalLength，这里不影响结果（长度已经算好），
    // 但为了内部状态一致，先保存再恢复
    const savedLength = this.totalLength;
    this.accept(padding);
    this.totalLength = savedLength;

    return (
      wordToHex(this.a) +
      wordToHex(this.b) +
      wordToHex(this.c) +
      wordToHex(this.d)
    );
  }

  /**
   * 处理一个 64 字节块。
   * @param {Uint8Array} bytes
   * @param {number} offset
   */
  processBlock(bytes, offset) {
    const words = this.words;
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      // 小端读取 32 位
      words[i] = (bytes[j] | (bytes[j + 1] << 8) | (bytes[j + 2] << 16) | (bytes[j + 3] << 24)) | 0;
    }

    let a = this.a;
    let b = this.b;
    let c = this.c;
    let d = this.d;

    for (let i = 0; i < 64; i++) {
      let f;
      let g;

      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }

      const tmp = d;
      d = c;
      c = b;
      const sum = (a + f + K[i] + words[g]) | 0;
      b = (b + rotateLeft(sum, S[i])) | 0;
      a = tmp;
    }

    this.a = (this.a + a) | 0;
    this.b = (this.b + b) | 0;
    this.c = (this.c + c) | 0;
    this.d = (this.d + d) | 0;
  }
}

/**
 * 计算一段字节的 MD5（小文件用）。
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function md5Bytes(bytes) {
  const md5 = new Md5();
  md5.accept(bytes);
  return md5.digest();
}

/**
 * 分块计算 File / Blob 的 MD5。
 *
 * 对应安卓版 LocalFileEngine.calculateMd5(file)：**永远真实计算，不复用任何缓存**。
 * 安卓版曾用「大小相同 + 时间戳接近就复用旧 MD5」做过优化，结果导致
 * 「存档覆盖写、大小不变」时改动同步不上去，已删除。
 *
 * @param {File|Blob} file
 * @param {Object} [options]
 * @param {number} [options.chunkSize] 每块读取大小，默认 4MB
 * @param {(loaded: number, total: number) => void} [options.onProgress]
 *        每读完一块回调一次，用于日志/进度显示
 * @returns {Promise<string>} 32 位小写 hex
 */
export async function md5File(file, options = {}) {
  const chunkSize = options.chunkSize || CHUNK_SIZE;
  const total = file.size;
  const md5 = new Md5();

  if (total === 0) {
    return md5.digest();
  }

  let offset = 0;
  while (offset < total) {
    const end = Math.min(offset + chunkSize, total);
    const slice = file.slice(offset, end);
    const buffer = await slice.arrayBuffer();
    md5.accept(new Uint8Array(buffer));
    offset = end;
    if (options.onProgress) {
      options.onProgress(offset, total);
    }
  }

  return md5.digest();
}

/** 32 位循环左移 */
function rotateLeft(value, bits) {
  return ((value << bits) | (value >>> (32 - bits))) | 0;
}

/** 32 位整数转小端 8 位 hex */
function wordToHex(word) {
  let hex = '';
  for (let i = 0; i < 4; i++) {
    const byte = (word >>> (i * 8)) & 0xff;
    hex += (byte < 16 ? '0' : '') + byte.toString(16);
  }
  return hex;
}
