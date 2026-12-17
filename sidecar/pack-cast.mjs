/**
 * Pack an original 4-column × 2-row WebP (3:4 tiles) into the existing CSS
 * route. Keeps the source image untouched and does not alter any other file.
 * Usage: node sidecar/pack-cast.mjs /path/to/cast.webp
 */
import {readFileSync,writeFileSync} from 'node:fs';
const input=process.argv[2];
if (!input) throw new Error('Usage: node sidecar/pack-cast.mjs /path/to/cast.webp');
const img=readFileSync(input);
if (img.length<30 || img.length>4*1024*1024 || img.toString('ascii',0,4)!=='RIFF' ||
    img.toString('ascii',8,12)!=='WEBP' || img.readUInt32LE(4)+8!==img.length) {
  throw new Error('Expected a valid WebP atlas no larger than 4 MiB');
}
let dims;
for (let at=12; at+8<=img.length;) {
  const code=img.toString('ascii',at,at+4), n=img.readUInt32LE(at+4), payload=at+8;
  if (payload+n>img.length) break;
  if (code==='VP8X' && n>=10) {
    if (img[payload]&2) throw new Error('The cast atlas must be a still image');
    dims=[img.readUIntLE(payload+4,3)+1,img.readUIntLE(payload+7,3)+1];
  } else if (!dims && code==='VP8 ' && n>=10 && img.readUIntBE(payload+3,3)===0x9d012a) {
    dims=[img.readUInt16LE(payload+6)&0x3fff,img.readUInt16LE(payload+8)&0x3fff];
  } else if (!dims && code==='VP8L' && n>=5 && img[payload]===0x2f) {
    const header=img.readUInt32LE(payload+1);
    dims=[(header&0x3fff)+1,((header>>>14)&0x3fff)+1];
  }
  at=payload+n+(n&1);
}
if (!dims || dims[0]%4 || dims[1]%2 || dims[0]*2!==dims[1]*3) {
  throw new Error('Expected a 4×2 atlas made of equal 3:4 portrait tiles');
}
const css=new URL('./hive.css',import.meta.url), cur=readFileSync(css,'utf8');
const start='/* CAST_SHEET_START */', stop='/* CAST_SHEET_END */';
const a=cur.indexOf(start), b=cur.indexOf(stop,a);
if (a<0 || b<0 || cur.lastIndexOf(start)!==a || cur.lastIndexOf(stop)!==b) {
  throw new Error('Expected one cast atlas placeholder in hive.css');
}
const block=`\n:root{--cast-sheet:url("data:image/webp;base64,${img.toString('base64')}");--cast-fallback-opacity:0}\n`;
writeFileSync(css,cur.slice(0,a+start.length)+block+cur.slice(b));
console.log(`Packed ${dims[0]}×${dims[1]} cast atlas, ${img.length} bytes`);
