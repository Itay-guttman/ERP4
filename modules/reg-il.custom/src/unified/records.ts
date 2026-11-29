import { Decimal } from 'decimal.js';
import { sanitize } from './encoding.ts';

/**
 * Unified file 1.31 record layouts (docs/regulation/il/unified-file-131.md §2-§3). Each record is
 * a list of fields in order: [field number, kind, length, decimals]. Kinds: X text (left, space
 * padded), 9 unsigned number (right, zero padded), S signed amount (leading +/-, implied decimals),
 * U unsigned with implied decimals. Cancelled fields (length 0) are left out.
 */
type Kind = 'X' | '9' | 'S' | 'U';
type Field = [number, Kind, number, number?];

const X = (no: number, len: number): Field => [no, 'X', len];
const N = (no: number, len: number): Field => [no, '9', len];
/** S(i,d): one sign byte + i + d digits. */
const S = (no: number, i: number, d: number): Field => [no, 'S', 1 + i + d, d];
const U = (no: number, i: number, d: number): Field => [no, 'U', i + d, d];

export const LAYOUTS = {
  A000: {
    length: 466,
    fields: [
      X(1000, 4),
      X(1001, 5),
      N(1002, 15),
      N(1003, 9),
      N(1004, 15),
      X(1005, 8),
      N(1006, 8),
      X(1007, 20),
      X(1008, 20),
      N(1009, 9),
      X(1010, 20),
      N(1011, 1),
      X(1012, 50),
      N(1013, 1),
      N(1014, 1),
      N(1015, 9),
      N(1016, 9),
      X(1017, 10),
      X(1018, 50),
      X(1019, 50),
      X(1020, 10),
      X(1021, 30),
      X(1022, 8),
      N(1023, 4),
      N(1024, 8),
      N(1025, 8),
      N(1026, 8),
      N(1027, 4),
      N(1028, 1),
      N(1029, 1),
      X(1030, 20),
      X(1032, 3),
      N(1034, 1),
      X(1035, 46),
    ],
  },
  SUMMARY: { length: 19, fields: [X(1050, 4), N(1051, 15)] },
  A100: {
    length: 95,
    fields: [X(1100, 4), N(1101, 9), N(1102, 9), N(1103, 15), X(1104, 8), X(1105, 50)],
  },
  Z900: {
    length: 110,
    fields: [X(1150, 4), N(1151, 9), N(1152, 9), N(1153, 15), X(1154, 8), N(1155, 15), X(1156, 50)],
  },
  C100: {
    length: 444,
    fields: [
      X(1200, 4),
      N(1201, 9),
      N(1202, 9),
      N(1203, 3),
      X(1204, 20),
      N(1205, 8),
      N(1206, 4),
      X(1207, 50),
      X(1208, 50),
      X(1209, 10),
      X(1210, 30),
      X(1211, 8),
      X(1212, 30),
      X(1213, 2),
      X(1214, 15),
      N(1215, 9),
      N(1216, 8),
      S(1217, 12, 2),
      X(1218, 3),
      S(1219, 12, 2),
      S(1220, 12, 2),
      S(1221, 12, 2),
      S(1222, 12, 2),
      S(1223, 12, 2),
      S(1224, 9, 2),
      X(1225, 15),
      X(1226, 10),
      X(1228, 1),
      N(1230, 8),
      X(1231, 7),
      X(1233, 9),
      N(1234, 7),
      X(1235, 13),
    ],
  },
  D110: {
    length: 339,
    fields: [
      X(1250, 4),
      N(1251, 9),
      N(1252, 9),
      N(1253, 3),
      X(1254, 20),
      N(1255, 4),
      N(1256, 3),
      X(1257, 20),
      N(1258, 1),
      X(1259, 20),
      X(1260, 30),
      X(1261, 50),
      X(1262, 30),
      X(1263, 20),
      S(1264, 12, 4),
      S(1265, 12, 2),
      S(1266, 12, 2),
      S(1267, 12, 2),
      U(1268, 2, 2),
      X(1270, 7),
      N(1272, 8),
      N(1273, 7),
      X(1274, 7),
      X(1275, 21),
    ],
  },
  D120: {
    length: 222,
    fields: [
      X(1300, 4),
      N(1301, 9),
      N(1302, 9),
      N(1303, 3),
      X(1304, 20),
      N(1305, 4),
      N(1306, 1),
      N(1307, 10),
      N(1308, 10),
      N(1309, 15),
      N(1310, 10),
      N(1311, 8),
      S(1312, 12, 2),
      N(1313, 1),
      X(1314, 20),
      N(1315, 1),
      X(1320, 7),
      N(1322, 8),
      N(1323, 7),
      X(1324, 60),
    ],
  },
  B100: {
    length: 317,
    fields: [
      X(1350, 4),
      N(1351, 9),
      N(1352, 9),
      N(1353, 10),
      N(1354, 5),
      N(1355, 8),
      X(1356, 15),
      X(1357, 20),
      N(1358, 3),
      X(1359, 20),
      N(1360, 3),
      X(1361, 50),
      N(1362, 8),
      N(1363, 8),
      X(1364, 15),
      X(1365, 15),
      N(1366, 1),
      X(1367, 3),
      S(1368, 12, 2),
      S(1369, 12, 2),
      S(1370, 9, 2),
      X(1371, 10),
      X(1372, 10),
      X(1374, 7),
      N(1375, 8),
      X(1376, 9),
      X(1377, 25),
    ],
  },
  B110: {
    length: 376,
    fields: [
      X(1400, 4),
      N(1401, 9),
      N(1402, 9),
      X(1403, 15),
      X(1404, 50),
      X(1405, 15),
      X(1406, 30),
      X(1407, 50),
      X(1408, 10),
      X(1409, 30),
      X(1410, 8),
      X(1411, 30),
      X(1412, 2),
      X(1413, 15),
      S(1414, 12, 2),
      S(1415, 12, 2),
      S(1416, 12, 2),
      N(1417, 4),
      N(1419, 9),
      X(1421, 7),
      S(1422, 12, 2),
      X(1423, 3),
      X(1424, 16),
    ],
  },
  M100: {
    length: 298,
    fields: [
      X(1450, 4),
      N(1451, 9),
      N(1452, 9),
      X(1453, 20),
      X(1454, 20),
      X(1455, 20),
      X(1456, 50),
      X(1457, 10),
      X(1458, 30),
      X(1459, 20),
      S(1460, 9, 2),
      S(1461, 9, 2),
      S(1462, 9, 2),
      U(1463, 8, 2),
      U(1464, 8, 2),
      X(1465, 50),
    ],
  },
} as const satisfies Record<string, { length: number; fields: Field[] }>;

export type RecordType = keyof typeof LAYOUTS;
export type Values = Record<number, string | number | Decimal | null | undefined>;

export class UnifiedFileError extends Error {}

function cell(f: Field, v: Values[number]): string {
  const [no, kind, len, dec = 0] = f;
  if (kind === 'X') {
    const s = sanitize(v == null ? '' : String(v));
    return s.length > len ? s.slice(0, len) : s.padEnd(len, ' ');
  }
  if (kind === '9') {
    const s = v == null || v === '' ? '' : String(v).replace(/\D/g, '');
    if (s.length > len) throw new UnifiedFileError(`field ${no}: ${s} does not fit ${len} digits`);
    return s.padStart(len, '0');
  }
  const d = new Decimal(v == null || v === '' ? 0 : (v as Decimal.Value));
  const scaled = d
    .abs()
    .times(new Decimal(10).pow(dec))
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
    .toFixed(0);
  if (kind === 'U') {
    if (d.isNeg()) throw new UnifiedFileError(`field ${no} cannot be negative`);
    if (scaled.length > len) throw new UnifiedFileError(`field ${no}: ${d.toFixed()} is too large`);
    return scaled.padStart(len, '0');
  }
  // Zero is written as positive (§1.7).
  const sign = d.isNeg() && !d.isZero() ? '-' : '+';
  if (scaled.length > len - 1)
    throw new UnifiedFileError(`field ${no}: ${d.toFixed()} is too large`);
  return sign + scaled.padStart(len - 1, '0');
}

/** One fixed-width record; throws if the layout and the result disagree. */
export function record(type: RecordType, values: Values): string {
  const layout = LAYOUTS[type];
  const out = layout.fields.map((f) => cell(f as Field, values[f[0]])).join('');
  if (out.length !== layout.length)
    throw new UnifiedFileError(`${type} is ${out.length} long, expected ${layout.length}`);
  return out;
}

/** Document numbers as 20 characters: series letters left, then zero-padded digits (§3.10). */
export function docNumber(series: string, n: string | number): string {
  const digits = String(n).replace(/\D/g, '');
  const s = series.slice(0, 5);
  return s + digits.padStart(20 - s.length, '0');
}
