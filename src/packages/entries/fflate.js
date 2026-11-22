// Only the synchronous half: the async functions start Web Workers, which the sandbox doesn't have.
export {
  compressSync, decompressSync, deflateSync, gunzipSync, gzipSync, inflateSync, strFromU8, strToU8, unzipSync, unzlibSync, zipSync, zlibSync,
  Decompress, Deflate, Gunzip, Gzip, Inflate, Unzip, UnzipInflate, UnzipPassThrough, Unzlib, Zip, ZipDeflate, ZipPassThrough, Zlib,
} from "fflate";
